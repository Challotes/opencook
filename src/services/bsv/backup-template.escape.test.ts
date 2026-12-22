/**
 * Recovery file: user text embedded in the file's <script> can't break it.
 *
 * The file embeds its data RAW inside an inline <script>, between the
 * `// @BACKUP_DATA_START` / `// @BACKUP_DATA_END` markers. A hint (or a name
 * carried in from an imported file) containing `</script>`, `<!--`, or
 * `}; // @BACKUP_DATA_END` used to break the file's offline unlock and/or
 * OpenCook's own Restore. `jsonForScript` escapes `<`, `/`, U+2028, U+2029.
 *
 * The "regression" tests run the SAME checks on the old raw JSON.stringify
 * embed and require them to fail, so these tests can't pass vacuously.
 */
import { describe, expect, it } from "vitest";
import { generateBackupHtml, jsonForScript, RECOVERY_FILE_VERSION } from "./backup-template";
import { encryptWif } from "./crypto";
import { parseRecoveryText } from "./restore-from-file";

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

/** Hints that break the old embed: one ends the script, one ends the marker regex. */
const SCRIPT_BREAKER = "x</script><script>alert(1)</script><!--y</SCRIPT >z";
const MARKER_BREAKER = "x}; // @BACKUP_DATA_END y";

const WIF = "L1YfMhrPTuLXcYRZmYFuXjhPHYUAQyQFtpTMaKgVpJbXWnKMFhbe";
const PASSPHRASE = "correct horse battery staple";

function baseData(hint: string, name = `anon_t${LS}e${PS}st`, wif_encrypted = "enc:abc/def+g==") {
  return {
    name,
    address: "19j9p7Y8kmvmdAvkNfbLaygKAu3igr2mCH",
    wif_encrypted,
    pathType: "save" as const,
    hint,
    createdAt: "2026-12-22T00:00:00.000Z",
  };
}

/** The file as the OLD code built it: same template, raw JSON.stringify data. */
function oldEmbed(data: ReturnType<typeof baseData>): string {
  const full = { ...data, fileVersion: RECOVERY_FILE_VERSION };
  const html = generateBackupHtml(data);
  const safe = jsonForScript(full);
  expect(html.includes(safe), "safe data not found in file").toBe(true);
  return html.replace(safe, () => JSON.stringify(full));
}

/** Text between the two markers (the data line). */
function dataBlock(html: string): string {
  const s = html.indexOf("// @BACKUP_DATA_START");
  const e = html.indexOf("// @BACKUP_DATA_END", s);
  expect(s).toBeGreaterThan(-1);
  expect(e).toBeGreaterThan(s);
  return html.slice(s + "// @BACKUP_DATA_START".length, e);
}

/**
 * Where the HTML tokenizer really ends the data <script>: the FIRST
 * case-insensitive `</script` followed by whitespace, `/` or `>`.
 */
function realScriptEnd(html: string): number {
  const from = html.indexOf("// @BACKUP_DATA_START");
  const m = /<\/script[\s/>]/i.exec(html.slice(from));
  expect(m, "no closing tag after the data").not.toBeNull();
  return from + (m as RegExpExecArray).index;
}

/** The script as the browser would run it: from its <script> to the real end. */
function dataScript(html: string): string {
  const start = html.lastIndexOf("<script>", html.indexOf("// @BACKUP_DATA_START"));
  return html.slice(start + "<script>".length, realScriptEnd(html));
}

describe("recovery file: user text can't break the embedded script", () => {
  for (const [label, hint] of [
    ["</script> and <!-- in the hint", SCRIPT_BREAKER],
    ["the END marker in the hint", MARKER_BREAKER],
  ] as const) {
    describe(label, () => {
      const data = baseData(hint);
      const html = generateBackupHtml(data);

      it("has no `<` at all inside the data block", () => {
        expect(dataBlock(html)).not.toContain("<");
      });

      it("the script ends at the template's own closing tag (after the data and the code)", () => {
        const end = realScriptEnd(html);
        expect(end).toBeGreaterThan(html.indexOf("// @BACKUP_DATA_END"));
        expect(end).toBeGreaterThan(html.indexOf("async function handleDecrypt"));
      });

      it("OpenCook's Restore reads back the identical hint and name", () => {
        const parsed = parseRecoveryText(html);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok || parsed.payload.kind !== "encrypted")
          throw new Error("not parsed as encrypted");
        expect(parsed.payload.hint).toBe(hint);
        expect(parsed.payload.name).toBe(data.name);
        expect(parsed.payload.wif_encrypted).toBe(data.wif_encrypted);
      });

      it("the JS engine reads back the identical data", () => {
        const line = dataBlock(html)
          .trim()
          .replace(/^const BACKUP_DATA\s*=\s*/, "")
          .replace(/;$/, "");
        const value = new Function(`return ${line};`)() as Record<string, unknown>;
        expect(value).toEqual({ ...data, fileVersion: RECOVERY_FILE_VERSION });
      });

      it("REGRESSION: the old raw embed fails these checks", () => {
        const old = oldEmbed(data);
        if (hint === SCRIPT_BREAKER) {
          expect(dataBlock(old)).toContain("<");
          // The tokenizer ends the script INSIDE the data: the unlock code is cut off.
          expect(realScriptEnd(old)).toBeLessThan(old.indexOf("async function handleDecrypt"));
        } else {
          expect(parseRecoveryText(old).ok).toBe(false);
        }
      });
    });
  }

  it("the file's own unlock still decrypts with a hostile hint", async () => {
    const encrypted = await encryptWif(WIF, PASSPHRASE);
    const html = generateBackupHtml(
      baseData(`${SCRIPT_BREAKER}${MARKER_BREAKER}`, "anon_x", encrypted)
    );
    const script = dataScript(html);
    // Run the real script up to handleDecrypt (the rest touches the page).
    const code = script.slice(0, script.indexOf("async function handleDecrypt"));
    // A stub page for the few DOM touches that run at load (not part of decrypt).
    const el = () => ({ style: {}, value: "", addEventListener() {}, classList: { add() {} } });
    const page = { getElementById: el, querySelector: el, documentElement: el() };
    const run = new Function(
      "document",
      `${code}\nreturn decryptStr(BACKUP_DATA.wif_encrypted, ${JSON.stringify(PASSPHRASE)});`
    );
    expect(await run(page)).toBe(WIF);
  });

  it("escapes only inside strings: structure, numbers and base64 are unchanged", () => {
    const v = { a: "</script>//<!--", b: 1, c: "ab/cd+ef==", d: [LS, PS] };
    const out = jsonForScript(v);
    expect(out).not.toContain("<");
    expect(out).not.toContain(LS);
    expect(out).not.toContain(PS);
    expect(out).not.toContain("//");
    expect(JSON.parse(out)).toEqual(v);
  });
});
