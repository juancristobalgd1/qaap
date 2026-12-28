// Copyright (C) 2026 Theia contributors and Qaap product fork.
// SPDX-License-Identifier: EPL-2.0 OR GPL-2.0-only WITH Classpath-exception-2.0

declare module 'fast-formula-parser' {
    interface Position { row: number; col: number; sheet: string }
    class FormulaParser {
        constructor(options: {
            onCell(ref: Position): unknown;
            onRange(ref: { sheet: string; from: Position; to: Position }): unknown[][];
            onVariable?(name: string, sheet: string, position: Position): unknown;
            functions?: Record<string, (...args: unknown[]) => unknown>;
        });
        supportedFunctions(): string[];
        parse(input: string, position: Position): unknown;
        static FormulaError: new (code: string) => Error;
        static SSF: { format(pattern: string, value: number | string): string };
    }
    export = FormulaParser;
}
