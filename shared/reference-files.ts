export const maxReferenceFileBytes = 16 * 1024;
export const referenceFileFormats = ['txt', 'md', 'json', 'csv'] as const;
export type ReferenceFileFormat = typeof referenceFileFormats[number];

export type ReferenceFile = {
  name: string;
  format: ReferenceFileFormat;
  text: string;
};
