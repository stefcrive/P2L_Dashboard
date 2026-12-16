-- One SQL statement per write, shared by Neon, offline PGlite and Supabase.
ALTER TABLE public.client_result_files
  ADD COLUMN IF NOT EXISTS imported_sha256 text,
  ADD COLUMN IF NOT EXISTS parser_version integer;

CREATE TABLE IF NOT EXISTS public.stock_requests (
  request_id uuid PRIMARY KEY,
  material_id uuid NOT NULL REFERENCES public.materials_inventory(id) ON DELETE CASCADE,
  request jsonb NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON public.stock_requests FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.p2l_adjust_stock(payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  item public.materials_inventory;
  prior public.stock_requests;
  req uuid := (payload->>'requestId')::uuid;
  operation text := payload->>'action';
  quantity numeric := (payload->>'amount')::numeric;
  previous numeric;
  balance numeric;
  answer jsonb;
BEGIN
  IF operation IS NULL OR operation NOT IN ('consume','restock','set_stock','set_minimum')
      OR quantity IS NULL OR quantity < 0 OR (quantity=0 AND operation IN ('consume','restock')) THEN
    RAISE EXCEPTION 'Invalid stock adjustment' USING ERRCODE='22023';
  END IF;
  SELECT * INTO STRICT item FROM public.materials_inventory
    WHERE id=(payload->>'materialId')::uuid FOR UPDATE;
  IF req IS NOT NULL THEN
    SELECT * INTO prior FROM public.stock_requests WHERE request_id=req;
    IF FOUND THEN
      IF prior.request <> payload THEN
        RAISE EXCEPTION 'Request ID already used for another change' USING ERRCODE='23505';
      END IF;
      RETURN prior.response;
    END IF;
  END IF;
  previous := coalesce(item.current_stock,0);
  IF operation='set_minimum' THEN
    UPDATE public.materials_inventory SET minimum_stock=quantity WHERE id=item.id RETURNING * INTO item;
  ELSE
    IF operation='consume' AND item.material_type <> 'consumable' THEN
      RAISE EXCEPTION 'Only consumable materials can be consumed.' USING ERRCODE='22023';
    END IF;
    balance := CASE operation WHEN 'consume' THEN greatest(0,previous-quantity)
      WHEN 'restock' THEN previous+quantity ELSE quantity END;
    UPDATE public.materials_inventory SET current_stock=balance WHERE id=item.id RETURNING * INTO item;
    INSERT INTO public.material_stock_movements
      (material_id,movement_type,amount,previous_stock,new_stock,note)
      VALUES (item.id,operation,balance-previous,previous,balance,payload->>'note');
  END IF;
  answer := jsonb_build_object('record',to_jsonb(item),'previousStock',previous);
  IF req IS NOT NULL THEN
    INSERT INTO public.stock_requests(request_id,material_id,request,response)
      VALUES (req,item.id,payload,answer);
  END IF;
  RETURN answer;
END $$;

CREATE OR REPLACE VIEW public.p2l_complete_imports WITH (security_invoker=true) AS
SELECT f.source_document_id, f.parser_version, f.imported_sha256
FROM public.client_result_files f JOIN public.client_documents d ON d.id=f.source_document_id
WHERE f.imported_sha256=d.content_sha256 AND f.client_id=d.client_id
  AND f.status IN ('parsed','warning') AND f.row_count>0
  AND f.row_count=(SELECT count(*) FROM public.result_measurements r WHERE r.result_file_id=f.id)
  AND NOT EXISTS(SELECT 1 FROM public.result_measurements r WHERE r.result_file_id=f.id AND r.client_id<>f.client_id);
REVOKE ALL ON public.p2l_complete_imports FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.p2l_save_material(payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  input public.materials_inventory := jsonb_populate_record(NULL::public.materials_inventory,payload->'values');
  item public.materials_inventory;
  previous numeric;
  creating boolean := payload->>'id' IS NULL;
BEGIN
  IF input.current_stock<0 OR input.minimum_stock<0 OR input.suggested_stock<0 THEN
    RAISE EXCEPTION 'Stock quantities must be non-negative.' USING ERRCODE='22023';
  END IF;
  IF creating THEN
    INSERT INTO public.materials_inventory(normalized_key,name,part_number,description,material_type,
      equipment,availability_status,current_stock,minimum_stock,suggested_stock,unit,unit_cost,currency,
      provider_id,storage_location,notes,source_file,source_path,catalog_locked,source_sheet,supplier_reference,quantity_text)
    VALUES (input.normalized_key,input.name,input.part_number,input.description,input.material_type,
      input.equipment,coalesce(input.availability_status,'available'),input.current_stock,input.minimum_stock,input.suggested_stock,
      input.unit,input.unit_cost,coalesce(input.currency,'BRL'),input.provider_id,input.storage_location,input.notes,
      coalesce(input.source_file,'Manual catalog entry'),coalesce(input.source_path,'manual'),true,
      input.source_sheet,input.supplier_reference,input.quantity_text) RETURNING * INTO item;
  ELSE
    SELECT * INTO STRICT item FROM public.materials_inventory WHERE id=(payload->>'id')::uuid FOR UPDATE;
    input := jsonb_populate_record(item,payload->'values');
    previous := item.current_stock;
    IF payload ? 'expectedStock' AND previous IS DISTINCT FROM (payload->>'expectedStock')::numeric THEN
      RAISE EXCEPTION 'Stock changed. Refresh and review this item.' USING ERRCODE='40001';
    END IF;
    UPDATE public.materials_inventory SET name=input.name,part_number=input.part_number,
      description=input.description,material_type=input.material_type,equipment=input.equipment,
      availability_status=input.availability_status,current_stock=input.current_stock,
      minimum_stock=input.minimum_stock,suggested_stock=input.suggested_stock,unit=input.unit,
      unit_cost=input.unit_cost,currency=input.currency,provider_id=input.provider_id,
      storage_location=input.storage_location,supplier_reference=input.supplier_reference,notes=input.notes,catalog_locked=true
    WHERE id=item.id RETURNING * INTO item;
  END IF;
  IF previous IS DISTINCT FROM item.current_stock THEN
    INSERT INTO public.material_stock_movements(material_id,movement_type,amount,previous_stock,new_stock,note)
      VALUES (item.id,CASE WHEN creating THEN 'catalog_create' ELSE 'catalog_edit' END,
        coalesce(item.current_stock,0)-coalesce(previous,0),previous,item.current_stock,
        CASE WHEN creating THEN 'Initial stock from catalog entry.' ELSE 'Updated from material record.' END);
  END IF;
  RETURN to_jsonb(item);
END $$;

CREATE OR REPLACE FUNCTION public.p2l_import_results(payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
DECLARE
  customer public.clients;
  doc public.client_documents;
  workbook uuid;
  old_client uuid;
  source_year int := (payload->>'year')::int;
  expected int := jsonb_array_length(payload->'measurements');
  inserted int;
BEGIN
  IF coalesce(expected,0)=0 THEN
    RAISE EXCEPTION 'No measurements found. Existing results are unchanged.' USING ERRCODE='22023';
  END IF;
  IF payload->>'clientId' IS NULL THEN
    INSERT INTO public.clients(name,folder_slug,categories)
    VALUES (payload->>'clientName',payload->>'folderSlug',ARRAY['analysis'])
    ON CONFLICT(folder_slug) DO NOTHING;
    SELECT * INTO STRICT customer FROM public.clients WHERE folder_slug=payload->>'folderSlug' FOR UPDATE;
  ELSE
    SELECT * INTO STRICT customer FROM public.clients WHERE id=(payload->>'clientId')::uuid FOR UPDATE;
  END IF;
  SELECT client_id INTO old_client FROM public.client_documents WHERE relative_path=payload->>'relativePath' FOR UPDATE;
  INSERT INTO public.client_documents(client_id,file_name,relative_path,absolute_path,year,extension,category,
    inferred_document_date,file_size_bytes,mime_type,content_sha256,content,storage_origin)
  VALUES (customer.id,payload->>'fileName',payload->>'relativePath',payload->>'absolutePath',
    source_year,payload->>'extension','analysis',(payload->>'resultDate')::date,
    (payload->>'byteLength')::bigint,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    payload->>'digest',decode(payload->>'base64','base64'),payload->>'storageOrigin')
  ON CONFLICT(relative_path) DO UPDATE SET client_id=excluded.client_id,file_name=excluded.file_name,
    absolute_path=excluded.absolute_path,year=excluded.year,extension=excluded.extension,category='analysis',
    inferred_document_number=NULL,inferred_document_date=excluded.inferred_document_date,
    file_size_bytes=excluded.file_size_bytes,mime_type=excluded.mime_type,content_sha256=excluded.content_sha256,
    content=excluded.content,storage_origin=excluded.storage_origin RETURNING * INTO doc;
  INSERT INTO public.client_result_files(client_id,source_document_id,analysis_series,result_date,row_count,
    identifier_1_count,species_count,status,import_error,imported_sha256,parser_version)
  VALUES (customer.id,doc.id,payload->>'analysisSeries',doc.inferred_document_date,expected,
    (payload->>'identifier1Count')::int,(payload->>'speciesCount')::int,
    CASE WHEN payload->>'warning' IS NULL THEN 'parsed' ELSE 'warning' END,payload->>'warning',
    doc.content_sha256,(payload->>'version')::int)
  ON CONFLICT(source_document_id) DO UPDATE SET client_id=excluded.client_id,analysis_series=excluded.analysis_series,
    result_date=excluded.result_date,row_count=excluded.row_count,identifier_1_count=excluded.identifier_1_count,
    species_count=excluded.species_count,status=excluded.status,import_error=excluded.import_error,
    imported_sha256=excluded.imported_sha256,parser_version=excluded.parser_version
  RETURNING id INTO workbook;
  DELETE FROM public.result_measurements WHERE result_file_id=workbook;
  INSERT INTO public.result_measurements(result_file_id,client_id,identifier_1,identifier_2,identifier_2_order,
    species,d13c_value,d13c_uncertainty,d18o_value,d18o_uncertainty,corrected_d13c,corrected_d18o,
    method,observation,source_sheet,source_row)
  SELECT workbook,customer.id,m.identifier_1,m.identifier_2,m.identifier_2_order,m.species,
    m.d13c_value,m.d13c_uncertainty,m.d18o_value,m.d18o_uncertainty,m.corrected_d13c,m.corrected_d18o,
    m.method,m.observation,m.source_sheet,m.source_row
  FROM jsonb_populate_recordset(NULL::public.result_measurements,payload->'measurements') m;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  IF inserted<>expected THEN RAISE EXCEPTION 'Incomplete result import'; END IF;
  UPDATE public.clients c SET total_documents=(SELECT count(*) FROM public.client_documents d WHERE d.client_id=c.id),
    categories=CASE WHEN 'analysis'=ANY(c.categories) THEN c.categories ELSE array_append(c.categories,'analysis') END,
    first_seen_year=least(c.first_seen_year,source_year),last_seen_year=greatest(c.last_seen_year,source_year)
    WHERE c.id=customer.id;
  IF old_client IS NOT NULL AND old_client<>customer.id THEN
    UPDATE public.clients SET total_documents=(SELECT count(*) FROM public.client_documents WHERE client_id=old_client)
      WHERE id=old_client;
  END IF;
  IF payload ? 'assistantUploadId' THEN
    UPDATE public.assistant_uploads SET attached_document_id=doc.id
      WHERE id=(payload->>'assistantUploadId')::uuid AND content_sha256=doc.content_sha256;
    IF NOT FOUND THEN RAISE EXCEPTION 'Assistant upload changed or expired'; END IF;
  END IF;
  RETURN jsonb_build_object('documentId',doc.id,'resultFileId',workbook,
    'client',jsonb_build_object('id',customer.id,'name',customer.name));
END $$;

REVOKE EXECUTE ON FUNCTION public.p2l_import_results(jsonb), public.p2l_adjust_stock(jsonb),
  public.p2l_save_material(jsonb) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    GRANT ALL ON public.stock_requests TO service_role;
    GRANT EXECUTE ON FUNCTION public.p2l_import_results(jsonb), public.p2l_adjust_stock(jsonb),
      public.p2l_save_material(jsonb) TO service_role;
  END IF;
END $$;

ALTER TABLE public.stock_requests ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.p2l_summary()
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  WITH open_invoices AS (
    SELECT count(*) n, coalesce(sum(total_amount),0) amount
      FROM public.client_invoices WHERE status IN ('sent','overdue')
  ), results AS (
    SELECT count(*) n, count(*) FILTER (WHERE status='draft') pending FROM public.client_results
  ), activity AS (
    (SELECT 'lab-'||id AS id, 'lab_book' AS kind, title, entry_type AS detail, status, occurred_at AS "occurredAt"
       FROM public.lab_book_entries ORDER BY occurred_at DESC, id LIMIT 8)
    UNION ALL
    (SELECT 'result-'||id, 'result', result_code, sample_reference, status, created_at
       FROM public.client_results ORDER BY created_at DESC, id LIMIT 8)
    UNION ALL
    (SELECT 'invoice-'||id, 'invoice', invoice_number, currency||' '||round(total_amount,2), status, created_at
       FROM public.client_invoices ORDER BY created_at DESC, id LIMIT 8)
    UNION ALL
    (SELECT 'workbook-'||f.id, 'workbook', d.file_name, f.row_count||' measurements', f.status, f.updated_at
       FROM public.client_result_files f JOIN public.client_documents d ON d.id=f.source_document_id
       ORDER BY f.updated_at DESC, f.id LIMIT 8)
  ), recent AS (SELECT * FROM activity ORDER BY "occurredAt" DESC,id LIMIT 8)
  SELECT jsonb_build_object(
    'pendingResults',results.pending,
    'maintenanceDue',(SELECT count(*) FROM public.lab_book_entries WHERE next_due_at<=now() AND status<>'cancelled'),
    'lastBackupAt',(SELECT max(completed_at) FROM public.backup_records WHERE verified AND status='verified' AND backup_type='full'),
    'metrics',jsonb_build_object(
      'clients',(SELECT count(*) FROM public.clients),
      'documents',(SELECT count(*) FROM public.client_documents),
      'results',results.n,
      'workbooks',(SELECT count(*) FROM public.client_result_files),
      'measurements',(SELECT count(*) FROM public.result_measurements),
      'openInvoices',open_invoices.n,'outstandingAmount',open_invoices.amount,
      'lowStock',(SELECT count(*) FROM public.materials_inventory WHERE material_type='consumable' AND current_stock<=minimum_stock),
      'activeProviders',(SELECT count(*) FROM public.providers WHERE status='active'),
      'assets',(SELECT count(*) FROM public.equipment_assets)),
    'recentActivity',coalesce((SELECT jsonb_agg(r ORDER BY r."occurredAt" DESC,r.id) FROM recent r),'[]')
  ) FROM results,open_invoices
$$;
REVOKE EXECUTE ON FUNCTION public.p2l_summary() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    GRANT EXECUTE ON FUNCTION public.p2l_summary() TO service_role;
    GRANT SELECT ON public.p2l_complete_imports TO service_role;
  END IF;
END $$;

-- Keep one snapshot for the page, summary and workbook metadata. A replaced
-- workbook changes the revision, so an old cursor cannot mix two imports.
CREATE OR REPLACE FUNCTION public.p2l_result_page(payload jsonb)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=pg_catalog,public AS $$
  WITH revision AS (
    SELECT count(*)||'/'||coalesce(extract(epoch FROM max(updated_at))::text,'') AS value
    FROM public.client_result_files
  ), filtered AS NOT MATERIALIZED (
    SELECT m.* FROM public.result_measurements m
    WHERE (NOT payload ? 'identifier1' OR m.identifier_1 IN (SELECT jsonb_array_elements_text(payload->'identifier1')))
      AND (NOT payload ? 'identifier2' OR m.identifier_2 IN (SELECT jsonb_array_elements_text(payload->'identifier2')))
      AND (NOT payload ? 'species' OR m.species IN (SELECT jsonb_array_elements_text(payload->'species')))
      AND (NOT payload ? 'clientId' OR m.client_id IN (SELECT jsonb_array_elements_text(payload->'clientId')::uuid))
      AND (NOT payload ? 'resultFileId' OR m.result_file_id IN (SELECT jsonb_array_elements_text(payload->'resultFileId')::uuid))
  ), anchor AS (
    SELECT * FROM filtered WHERE id=(payload->>'after')::uuid
  ), candidates AS (
    SELECT m.* FROM filtered m
    WHERE NOT payload ? 'after' OR
      (coalesce(m.identifier_2_order,'Infinity'::numeric),m.identifier_2,m.source_row,m.id)>
      (SELECT coalesce(identifier_2_order,'Infinity'::numeric),identifier_2,source_row,id FROM anchor)
    ORDER BY m.identifier_2_order NULLS LAST,m.identifier_2,m.source_row,m.id LIMIT 1001
  ), page AS (
    SELECT * FROM candidates ORDER BY identifier_2_order NULLS LAST,identifier_2,source_row,id LIMIT 1000
  ), stats AS (
    SELECT count(*) n, count(DISTINCT result_file_id) files,count(DISTINCT client_id) clients,
      count(DISTINCT species) species FROM filtered
  )
  SELECT jsonb_build_object(
    'expired',payload ? 'after' AND (NOT EXISTS(SELECT 1 FROM anchor) OR payload->>'revision' IS DISTINCT FROM revision.value),
    'revision',revision.value,
    'measurementCount',stats.n,
    'summary',jsonb_build_object('files',stats.files,'clients',stats.clients,'species',stats.species),
    'nextId',CASE WHEN (SELECT count(*) FROM candidates)>1000 THEN
      (SELECT id FROM page ORDER BY identifier_2_order DESC NULLS FIRST,identifier_2 DESC,source_row DESC,id DESC LIMIT 1) END,
    'measurements',coalesce((
      SELECT jsonb_agg((to_jsonb(m)-'created_at')||jsonb_build_object(
        'client',jsonb_build_object('id',c.id,'name',c.name),
        'result_file',jsonb_build_object('id',f.id,'analysis_series',f.analysis_series,'result_date',f.result_date,
          'source_document_id',f.source_document_id))
        ORDER BY m.identifier_2_order NULLS LAST,m.identifier_2,m.source_row,m.id)
      FROM page m JOIN public.clients c ON c.id=m.client_id JOIN public.client_result_files f ON f.id=m.result_file_id
    ),'[]'::jsonb),
    'resultFiles',CASE WHEN payload ? 'after' THEN '[]'::jsonb ELSE coalesce((
      SELECT jsonb_agg((to_jsonb(f)-'imported_sha256'-'parser_version')||jsonb_build_object(
        'client',jsonb_build_object('id',c.id,'name',c.name),
        'source_document',jsonb_build_object('id',d.id,'file_name',d.file_name,'relative_path',d.relative_path,
          'file_size_bytes',d.file_size_bytes))
        ORDER BY f.result_date DESC NULLS LAST,f.created_at DESC,f.id)
      FROM public.client_result_files f JOIN public.clients c ON c.id=f.client_id
        JOIN public.client_documents d ON d.id=f.source_document_id
    ),'[]'::jsonb) END
  ) FROM revision,stats
$$;

REVOKE EXECUTE ON FUNCTION public.p2l_result_page(jsonb) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
    GRANT EXECUTE ON FUNCTION public.p2l_result_page(jsonb) TO service_role;
  END IF;
END $$;
