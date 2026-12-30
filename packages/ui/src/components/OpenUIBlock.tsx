import { Renderer, createParser } from "@openuidev/react-lang";
import { openuiLibrary } from "../lib/openui-library";

const parser = createParser(openuiLibrary.toJSONSchema(), openuiLibrary.root);

export function isValidOpenUILang(code: string): boolean {
  try {
    const result = parser.parse(code);
    if (!result.root) return false;
    if (result.meta.errors.length > 0) return false;
    if ((result.meta.unresolved?.length ?? 0) > 0) return false;
    return true;
  } catch {
    return false;
  }
}

export function OpenUIBlock({ code }: { code: string }) {
  return (
    <div className="openui-block" data-openui-block="true">
      <Renderer response={code} library={openuiLibrary} />
    </div>
  );
}

export default OpenUIBlock;
