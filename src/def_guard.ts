import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Guards against silent vacuity: OpenROAD exits 0 and prints completion
 * markers even when link_design failed and `write_def` persisted nothing.
 * Every DEF-writing tool must call this before reporting success.
 */
export function artifactStamp(cwd: string | undefined, filename: string): string | undefined {
  try {
    const st = fs.lstatSync(path.resolve(cwd || process.cwd(), filename), { bigint: true });
    return [st.dev, st.ino, st.mtimeNs, st.ctimeNs, st.size].join(':');
  } catch { return undefined; }
}

export function assertDefWritten(cwd: string | undefined, defFile: string, before?: string, expectedTop?: string): string | null {
  if (before && before === artifactStamp(cwd, defFile)) return "DEF output is stale: " + defFile;
  const base = path.resolve(cwd || process.cwd());
  const abs = path.isAbsolute(defFile) ? defFile : path.join(base, defFile);
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile()) return "Expected a regular DEF file: " + defFile;
    if (st.size === 0) {
      return `DEF artifact ${defFile} is empty; the design likely failed to link (check read_verilog errors above).`;
    }
    const content = fs.readFileSync(abs, "utf8");
    const design = content.match(/^DESIGN\s+(\S+)\s*;/m);
    if (!design || (expectedTop && design[1] !== expectedTop) || !/^END DESIGN\s*$/m.test(content)) {
      return "Incomplete DEF or wrong DESIGN in " + defFile;
    }
    return null;
  } catch {
    return `DEF artifact ${defFile} was not written; the design likely failed to link (check read_verilog errors above).`;
  }
}
