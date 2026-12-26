// Minimal types for the bundled yaml build (see yaml.mjs). Only what the plugin uses.
export interface YamlProblem {
  code: string;
  message: string;
  linePos?: [{ line: number; col: number }, { line: number; col: number }?];
}
export interface ParseOptions {
  version?: "1.1" | "1.2";
  schema?: "core" | "failsafe" | "json" | "yaml-1.1";
  uniqueKeys?: boolean;
  prettyErrors?: boolean;
  strict?: boolean;
  customTags?: unknown[];
}
export interface ToJSOptions {
  maxAliasCount?: number;
}
export interface YamlDocument {
  errors: YamlProblem[];
  warnings: YamlProblem[];
  contents: unknown;
  toJS(options?: ToJSOptions): unknown;
}
export declare function parseDocument(source: string, options?: ParseOptions): YamlDocument;
export interface StringifyOptions {
  version?: "1.1" | "1.2";
  lineWidth?: number;
  minContentWidth?: number;
  indentSeq?: boolean;
  blockQuote?: boolean | "folded" | "literal";
  defaultStringType?: "BLOCK_FOLDED" | "BLOCK_LITERAL" | "PLAIN" | "QUOTE_DOUBLE" | "QUOTE_SINGLE";
  aliasDuplicateObjects?: boolean;
}
export declare function stringify(value: unknown, options?: StringifyOptions): string;
export declare function isAlias(node: unknown): boolean;
export declare function visit(node: unknown, visitor: (key: unknown, node: unknown) => unknown): void;
