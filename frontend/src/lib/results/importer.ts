import { cloudEnabled } from '@/lib/cloud/database';
import { storeCloudDocument } from '@/lib/cloud/files';
import 'server-only';

import { createHash } from 'node:crypto';
import path from 'node:path';

import { atomicWrite } from '@/lib/operations/atomic';
import {
  type ParsedResultWorkbook,
  type ResultFileMetadata,
  slugifyResultClient,
} from '@/lib/results/parser';

export type ResultClient = {
  id: string;
  name: string;
};

type ImportResultInput = {
  client: { id?: string; name: string };
  bytes: Uint8Array;
  metadata: ResultFileMetadata;
  parsed: ParsedResultWorkbook;
  relativePath: string;
  absolutePath: string;
  existingBlob?: string;
  assistantUploadId?: string;
  storageOrigin: 'folder' | 'upload';
};

export const RESULT_PARSER_VERSION = 1;

export async function importResultFile(input: ImportResultInput) {
  if (!input.parsed.measurements.length)
    throw new Error('No measurements found. Existing results are unchanged.');
  const contentSha256 = createHash('sha256').update(input.bytes).digest('hex');
  const reference = cloudEnabled()
    ? input.existingBlob === `blob://${contentSha256}`
      ? input.existingBlob
      : await storeCloudDocument(input.bytes)
    : null;
  const rows = input.parsed.measurements.map((measurement) => ({
    identifier_1: measurement.identifier1,
    identifier_2: measurement.identifier2,
    identifier_2_order: measurement.identifier2Order,
    species: measurement.species,
    d13c_value: measurement.d13cValue,
    d13c_uncertainty: measurement.d13cUncertainty,
    d18o_value: measurement.d18oValue,
    d18o_uncertainty: measurement.d18oUncertainty,
    corrected_d13c: measurement.correctedD13c,
    corrected_d18o: measurement.correctedD18o,
    method: measurement.method,
    observation: measurement.observation,
    source_sheet: measurement.sourceSheet,
    source_row: measurement.sourceRow,
  }));
  const result = await atomicWrite('p2l_import_results', {
    clientId: input.client.id,
    assistantUploadId: input.assistantUploadId,
    clientName: input.client.name,
    folderSlug: slugifyResultClient(input.client.name),
    fileName: input.metadata.fileName,
    relativePath: input.relativePath,
    absolutePath: reference ?? input.absolutePath,
    year: input.metadata.resultYear,
    extension: path.extname(input.metadata.fileName).toLowerCase() || '.xlsx',
    resultDate: input.metadata.resultDate,
    byteLength: input.bytes.byteLength,
    digest: contentSha256,
    base64: reference ? null : Buffer.from(input.bytes).toString('base64'),
    storageOrigin: input.storageOrigin,
    analysisSeries: input.metadata.analysisSeries,
    identifier1Count: input.parsed.identifier1Count,
    speciesCount: input.parsed.speciesCount,
    warning: input.parsed.warnings.join(' ') || null,
    version: RESULT_PARSER_VERSION,
    measurements: rows,
  });
  return {
    ...result,
    rowCount: rows.length,
    warnings: input.parsed.warnings,
    contentSha256,
  };
}
