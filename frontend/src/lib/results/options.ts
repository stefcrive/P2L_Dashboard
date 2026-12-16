export type OptionRow = {
  result_file_id: string;
  client_id: string;
  identifier_1: string;
  identifier_2: string;
  species: string | null;
  client: { id: string; name: string } | null;
};

// Five codes per row preserve duplicates and filter intersections. Keep
// null separate from the empty string and never key clients by display name.
const columns = [
  'result_file_id',
  'client_id',
  'identifier_1',
  'identifier_2',
  'species',
] as const;
export function packOptions(rows: OptionRow[]) {
  const dictionaries = columns.map(() => new Map<string | null, number>());
  const codes: number[] = [];
  const clients: OptionRow['client'][] = [];
  for (const row of rows) {
    columns.forEach((column, index) => {
      const dictionary = dictionaries[index];
      const value = row[column];
      let code = dictionary.get(value);
      if (code === undefined) {
        code = dictionary.size;
        dictionary.set(value, code);
        if (column === 'client_id') clients.push(row.client);
      }
      codes.push(code);
    });
  }
  return {
    values: dictionaries.map((dictionary) => Array.from(dictionary.keys())),
    clients,
    codes,
  };
}

export function unpackOptions({
  values,
  clients,
  codes,
}: ReturnType<typeof packOptions>): OptionRow[] {
  const rows: OptionRow[] = [];
  for (let offset = 0; offset < codes.length; offset += columns.length) {
    rows.push({
      result_file_id: values[0][codes[offset]]!,
      client_id: values[1][codes[offset + 1]]!,
      identifier_1: values[2][codes[offset + 2]]!,
      identifier_2: values[3][codes[offset + 3]]!,
      species: values[4][codes[offset + 4]],
      client: clients[codes[offset + 1]],
    });
  }
  return rows;
}
