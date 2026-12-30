import { describe, test, expect } from "bun:test";
import { parseOpenUIBlock, renderOpenUIComponent, SYSTEM_PROMPT } from "../components/OpenUI";
import type { InboxItem, BotProfileInfo } from "../types";

describe("OpenUI", () => {
  test("geçerli openui blok parse edilir", () => {
    const content = `\`\`\`openui
{
  "component": "OpenUICard",
  "props": {
    "title": "Test",
    "variant": "success"
  }
}
\`\`\``;

    const result = parseOpenUIBlock(content);
    expect(result.kind).toBe("openui");
    expect(result.data?.component).toBe("OpenUICard");
    expect(result.data?.props?.title).toBe("Test");
  });

  test("bozuk openui blok markdown'a düşer", () => {
    const content = `\`\`\`openui
{ broken json
\`\`\``;

    const result = parseOpenUIBlock(content);
    expect(result.kind).toBe("markdown");
    expect(result.error).toBeTruthy();
  });

  test("normal markdown bozulmuyor", () => {
    const content = `Bu bir **normal** markdown metni.\n\n- Liste\n- Maddeler`;

    const result = parseOpenUIBlock(content);
    expect(result.kind).toBe("markdown");
    expect(result.error).toBeUndefined();
  });

  test("OpenUICard render edilir", () => {
    const data = {
      component: "OpenUICard",
      props: { title: "Test", variant: "success" as const },
    };
    const result = renderOpenUIComponent(data, []);
    expect(result).toBeTruthy();
  });

  test("InboxCards render edilir", () => {
    const items: InboxItem[] = [
      { id: "1", agent: "bot1", kind: "approval", title: "Test", createdAt: Date.now() },
    ];
    const data = { component: "InboxCards", props: { items } };
    const result = renderOpenUIComponent(data, [] as BotProfileInfo[]);
    expect(result).toBeTruthy();
  });

  test("Bozuk component fallback", () => {
    const data = { component: "UnknownComponent", props: {} };
    const result = renderOpenUIComponent(data, []);
    expect(result).toBeTruthy();
  });
});
