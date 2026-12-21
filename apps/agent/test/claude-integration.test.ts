import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Runs just before each read of a file, so a test can change it under Shellbell's feet. */
const beforeRead = vi.hoisted(() => ({ fn: null as ((path: string) => void) | null }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((path: fs.PathOrFileDescriptor, options?: unknown) => {
      if (typeof path === "string") beforeRead.fn?.(path);
      return (actual.readFileSync as (p: unknown, o?: unknown) => unknown)(path, options);
    }) as typeof actual.readFileSync,
  };
});

const {
  claudeIntegrationStatus,
  installClaudeIntegration,
  refreshClaudeHookScript,
  uninstallClaudeIntegration,
} = await import("../src/claude-integration.js");

let dir: string;
let p: { settings: string; helperDir: string; node?: string };
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), "sb-claude-int-"));
  fs.mkdirSync(join(dir, "claude"));
  p = { settings: join(dir, "claude", "settings.json"), helperDir: join(dir, "helper") };
});
afterEach(() => {
  beforeRead.fn = null;
  fs.rmSync(dir, { recursive: true, force: true });
});
const text = () => fs.readFileSync(p.settings, "utf8");

describe("Claude Code settings edits", () => {
  it("keeps the owner's layout through setup and removal (finding 13)", () => {
    for (const original of [
      '{\n\t"model": "x",\n\t"permissions": {"allow": ["a", "b"]},\n\t"hooks": {\n\t\t"Stop": [{"hooks": [{"type": "command", "command": "mine"}]}]\n\t}\n}\n',
      '{"model":"x","permissions":{"allow":["a","b"]}}',
      '{\r\n    "model" : "x",\r\n    "env": { "A": "1" }\r\n}\r\n',
      "{}\n",
    ]) {
      fs.writeFileSync(p.settings, original);
      installClaudeIntegration(p);
      const added = text();
      expect(JSON.parse(added).hooks.SessionStart).toHaveLength(1);
      // What Shellbell didn't touch keeps its exact text.
      if (original.includes('"allow": ["a", "b"]')) {
        expect(added).toContain('\t"permissions": {"allow": ["a", "b"]},\n');
        expect(added).toContain('\n\t\t"SessionStart": [\n\t\t\t{\n\t\t\t\t"hooks": [');
        // An owner's one-line list stays on one line, with Shellbell's entry after theirs.
        expect(added).toContain(
          '"Stop": [{"hooks": [{"type": "command", "command": "mine"}]}, {"hooks":[',
        );
      }
      if (original.startsWith('{"model"')) expect(added).not.toContain("\n");
      if (original.includes("\r\n")) expect(added.replaceAll("\r\n", "")).not.toContain("\n");
      uninstallClaudeIntegration(p);
      expect(text()).toBe(original);
      fs.rmSync(p.helperDir, { recursive: true, force: true });
    }
  });

  it("keeps an owner's empty hook list, and won't edit keys given twice", () => {
    const original = '{\n  "hooks": {\n    "PreCompact": []\n  }\n}\n';
    fs.writeFileSync(p.settings, original);
    installClaudeIntegration(p);
    expect(JSON.parse(text()).hooks.PreCompact).toEqual([]);
    uninstallClaudeIntegration(p);
    expect(text()).toBe(original);
    for (const twice of [
      '{"hooks": {"Stop": {}, "Stop": []}}',
      '{"hooks": [], "hooks": {}}',
      '{"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "old"}]}], "Stop": []}}',
    ]) {
      fs.writeFileSync(p.settings, twice);
      expect(claudeIntegrationStatus(p).hooks).toBe("unknown");
      expect(() => installClaudeIntegration(p)).toThrow(
        /isn't settings Shellbell can safely change/,
      );
      expect(text()).toBe(twice);
    }
  });

  it("must not overwrite a change made while it was removing (finding 12)", () => {
    fs.writeFileSync(p.settings, '{\n  "model": "x"\n}\n');
    installClaudeIntegration(p);
    let once = true;
    beforeRead.fn = (path) => {
      // Claude saves /config just after Shellbell first read the file.
      if (path !== p.settings || !once) return;
      once = false;
      const now = JSON.parse(fs.readFileSync(path, "utf8"));
      beforeRead.fn = null;
      fs.writeFileSync(path, JSON.stringify({ ...now, theme: "light" }, null, 2));
      beforeRead.fn = () => {};
    };
    uninstallClaudeIntegration(p);
    const after = JSON.parse(text());
    expect(after.theme).toBe("light");
    expect(after.hooks).toBeUndefined();
    expect(claudeIntegrationStatus(p).installed).toBe(false);
  });

  it("gives up rather than overwrite a file that keeps changing", () => {
    installClaudeIntegration(p);
    let n = 0;
    // Every read sees a different file: removal stops, the hook stays and still runs.
    beforeRead.fn = function change(path: string) {
      if (path !== p.settings) return;
      beforeRead.fn = null;
      const hooks = JSON.parse(fs.readFileSync(path, "utf8")).hooks;
      fs.writeFileSync(path, JSON.stringify({ n: n++, hooks }));
      beforeRead.fn = change;
    };
    expect(() => uninstallClaudeIntegration(p)).toThrow(/changed while Shellbell was editing it/);
    beforeRead.fn = null;
    expect(JSON.parse(text()).hooks.Stop).toHaveLength(1);
    expect(fs.existsSync(join(p.helperDir, "claude-state-hook.cjs"))).toBe(true);
  });

  it("an older entry of its own, such as one Claude waited on, needs setup again", () => {
    installClaudeIntegration(p);
    expect(claudeIntegrationStatus(p).installed).toBe(true);
    const settings = JSON.parse(text());
    delete settings.hooks.PreToolUse[0].hooks[0].async;
    fs.writeFileSync(p.settings, JSON.stringify(settings));
    expect(claudeIntegrationStatus(p).installed).toBe(false);
    installClaudeIntegration(p);
    expect(JSON.parse(text()).hooks.PreToolUse).toEqual([
      {
        hooks: [{ type: "command", command: settings.hooks.Stop[0].hooks[0].command, async: true }],
      },
    ]);
  });

  it("points every profile's launcher at the Node Shellbell runs on now", () => {
    installClaudeIntegration({ ...p, node: "/gone/node" });
    const launchers = () =>
      fs
        .readdirSync(p.helperDir)
        .filter((name) => name.endsWith(".sh"))
        .map((name) => fs.readFileSync(join(p.helperDir, name), "utf8"));
    expect(launchers()[0]).toContain("node='/gone/node'");
    refreshClaudeHookScript(p);
    expect(launchers()[0]).toContain(`node='${process.execPath}'`);
  });
});
