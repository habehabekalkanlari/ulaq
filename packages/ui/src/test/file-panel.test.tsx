import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import ArtifactPanel, { type EditableFile } from "../components/ArtifactPanel";
import { ApiError } from "../api";

afterEach(() => cleanup());

const FILE_A = "/ws/notlar/rapor.md";
const FILE_B = "/ws/notlar/diger.md";

function file(path: string, content: string, version: string): EditableFile {
  return { path, content, version };
}

const editor = () => screen.getByLabelText("Dosya içeriği") as HTMLTextAreaElement;

describe("ArtifactPanel: yan panelde dosya düzenleme", () => {
  test("loadFile verilince dosya diskten okunur ve düzenlenebilir açılır; verilmezse salt-okunur kalır", async () => {
    const loadFile = mock(async (path: string) => file(path, "diskteki içerik", "v1"));
    const saveFile = mock(async (path: string, content: string) => file(path, content, "v2"));
    const { rerender } = render(
      <ArtifactPanel
        artifact={{ path: FILE_A, content: "eski artifact" }}
        onClose={() => {}}
        loadFile={loadFile}
        saveFile={saveFile}
      />,
    );
    expect(await screen.findByLabelText("Dosya içeriği")).toBeTruthy();
    expect(loadFile).toHaveBeenCalledWith(FILE_A);
    expect(editor().value).toBe("diskteki içerik");
    expect((screen.getByRole("button", { name: "Kaydet" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText("eski artifact")).toBeNull();

    // API verilmediğinde önceki gibi salt-okunur
    rerender(<ArtifactPanel artifact={{ path: FILE_A, content: "eski artifact" }} onClose={() => {}} />);
    expect(screen.queryByLabelText("Dosya içeriği")).toBeNull();
    expect(screen.getByText("eski artifact")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Kaydet" })).toBeNull();
  });

  test("değişiklik Kirli gösterir; Kaydet içerik ve açılış sürümüyle API'ye gider, sonra temizler", async () => {
    const loadFile = mock(async (path: string) => file(path, "diskteki", "v1"));
    const saveFile = mock(async (path: string, content: string) => file(path, content, "v2"));
    render(
      <ArtifactPanel
        artifact={{ path: FILE_A, content: "" }}
        onClose={() => {}}
        loadFile={loadFile}
        saveFile={saveFile}
      />,
    );
    await screen.findByLabelText("Dosya içeriği");
    const save = screen.getByRole("button", { name: "Kaydet" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(editor(), { target: { value: "düzenlendi" } });
    expect(save.disabled).toBe(false);
    expect(editor().className).toContain("dirty");

    fireEvent.click(save);
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    expect(saveFile).toHaveBeenCalledWith(FILE_A, "düzenlendi", "v1");
    expect(await screen.findByText("Kaydedildi")).toBeTruthy();
    expect(save.disabled).toBe(true);
    expect(editor().className).not.toContain("dirty");
  });

  test("Ctrl+S / Cmd+S kaydeder; kirli değilken bir şey yapmaz", async () => {
    const loadFile = mock(async (path: string) => file(path, "diskteki", "v1"));
    const saveFile = mock(async (path: string, content: string) => file(path, content, "v2"));
    render(
      <ArtifactPanel artifact={{ path: FILE_A, content: "" }} onClose={() => {}} loadFile={loadFile} saveFile={saveFile} />,
    );
    await screen.findByLabelText("Dosya içeriği");
    fireEvent.keyDown(editor(), { key: "s", ctrlKey: true });
    expect(saveFile).toHaveBeenCalledTimes(0);
    fireEvent.change(editor(), { target: { value: "yeni" } });
    fireEvent.keyDown(editor(), { key: "s", metaKey: true });
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(1));
    expect(editor().value).toBe("yeni");
  });

  test("okuma reddedilirse (kaçış/ikili/büyük) net mesaj gösterilir, düzenleyici açılmaz", async () => {
    const loadFile = mock(async () => {
      throw new ApiError("İkili dosya düzenlenemez: /ws/resim.bin", 415);
    });
    render(<ArtifactPanel artifact={{ path: "/ws/resim.bin", content: "" }} onClose={() => {}} loadFile={loadFile} />);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("İkili dosya düzenlenemez");
    expect(screen.queryByLabelText("Dosya içeriği")).toBeNull();
    expect(screen.getByRole("button", { name: "Paneli kapat" })).toBeTruthy();
  });

  test("çakışma: diskte değişen dosyada uyarı çıkar, taslak durur; 'Yine de kaydet' güncel sürümle yazar", async () => {
    let disk = "açıldı";
    const loadFile = mock(async (path: string) => file(path, disk, `v-${disk}`));
    const saveFile = mock(async (path: string, content: string, version: string) => {
      if (version !== `v-${disk}`) throw new ApiError("Dosya diskte değişti", 409);
      disk = content;
      return file(path, content, `v-${disk}`);
    });
    render(<ArtifactPanel artifact={{ path: FILE_A, content: "" }} onClose={() => {}} loadFile={loadFile} saveFile={saveFile} />);
    await screen.findByLabelText("Dosya içeriği");

    disk = "başkası değiştirdi"; // dış editör / tool yazdı
    fireEvent.change(editor(), { target: { value: "benim düzenim" } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("değişti");
    expect(editor().value).toBe("benim düzenim");
    const box = alert.closest(".artifact-conflict") as HTMLElement;
    expect(within(box).getByRole("button", { name: "Disktekini yükle" })).toBeTruthy();

    fireEvent.click(within(box).getByRole("button", { name: "Yine de kaydet" }));
    await waitFor(() => expect(saveFile).toHaveBeenCalledTimes(2));
    expect(saveFile).toHaveBeenLastCalledWith(FILE_A, "benim düzenim", "v-başkası değiştirdi");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(editor().value).toBe("benim düzenim");
  });

  test("çakışmada 'Disktekini yükle' taslağı bırakıp güncel içeriği gösterir", async () => {
    let disk = "açıldı";
    const loadFile = mock(async (path: string) => file(path, disk, `v-${disk}`));
    const saveFile = mock(async (_p: string, _c: string, version: string) => {
      if (version !== `v-${disk}`) throw new ApiError("Dosya diskte değişti", 409);
      return file(FILE_A, _c, "v2");
    });
    render(<ArtifactPanel artifact={{ path: FILE_A, content: "" }} onClose={() => {}} loadFile={loadFile} saveFile={saveFile} />);
    await screen.findByLabelText("Dosya içeriği");
    disk = "güncel";
    fireEvent.change(editor(), { target: { value: "benim" } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    fireEvent.click(await screen.findByRole("button", { name: "Disktekini yükle" }));
    await waitFor(() => expect(editor().value).toBe("güncel"));
    expect(editor().className).not.toContain("dirty");
  });

  test("kaydetme hatası (çakışma dışı) uyarı ile gösterilir, taslak kaybolmaz", async () => {
    const loadFile = mock(async (path: string) => file(path, "diskteki", "v1"));
    const saveFile = mock(async () => {
      throw new ApiError("Oturum silinemedi: disk dolu", 500);
    });
    render(<ArtifactPanel artifact={{ path: FILE_A, content: "" }} onClose={() => {}} loadFile={loadFile} saveFile={saveFile} />);
    await screen.findByLabelText("Dosya içeriği");
    fireEvent.change(editor(), { target: { value: "taslak" } });
    fireEvent.click(screen.getByRole("button", { name: "Kaydet" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("disk dolu");
    expect(editor().value).toBe("taslak");
  });
});

describe("ArtifactPanel: kaydedilmemiş değişiklikle kapatma", () => {
  function setup() {
    const onClose = mock(() => {});
    const saveFile = mock(async (path: string, content: string) => file(path, content, "v2"));
    render(
      <ArtifactPanel
        artifact={{ path: FILE_A, content: "" }}
        onClose={onClose}
        loadFile={async (path) => file(path, "diskteki", "v1")}
        saveFile={saveFile}
      />,
    );
    return { onClose, saveFile };
  }

  test("kirli değilken kapatma doğrudan kapanır", async () => {
    const { onClose } = setup();
    await screen.findByLabelText("Dosya içeriği");
    fireEvent.click(screen.getByRole("button", { name: "Paneli kapat" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  test("kirliyken kapatma sorar: İptal açık bırakır, Kaydetmeden kapat kaydetmez, Kaydet ve kapat önce kaydeder", async () => {
    const { onClose, saveFile } = setup();
    await screen.findByLabelText("Dosya içeriği");
    fireEvent.change(editor(), { target: { value: "taslak" } });

    fireEvent.click(screen.getByRole("button", { name: "Paneli kapat" }));
    const dialog = await screen.findByRole("dialog", { name: "Kaydedilmemiş değişiklik" });
    expect(onClose).toHaveBeenCalledTimes(0);
    expect(dialog.textContent).toContain("rapor.md");

    fireEvent.click(within(dialog).getByRole("button", { name: "İptal" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(0);
    expect(editor().value).toBe("taslak");

    fireEvent.click(screen.getByRole("button", { name: "Paneli kapat" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Kaydet ve kapat" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(saveFile).toHaveBeenCalledWith(FILE_A, "taslak", "v1");

    fireEvent.change(editor(), { target: { value: "başka taslak" } });
    fireEvent.click(screen.getByRole("button", { name: "Paneli kapat" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Kaydetmeden kapat" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
    expect(saveFile).toHaveBeenCalledTimes(1);
  });

  test("sayfa kapatılırken tarayıcıya kaydedilmemiş değişiklik bildirilir", async () => {
    setup();
    await screen.findByLabelText("Dosya içeriği");
    const clean = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);

    fireEvent.change(editor(), { target: { value: "taslak" } });
    const dirty = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
  });

  test("başka dosyaya geçerken kaydedilmemiş taslak o dosya için hatırlanır", async () => {
    const saveFile = mock(async (path: string, content: string) => file(path, content, "v2"));
    const { rerender } = render(
      <ArtifactPanel
        artifact={{ path: FILE_A, content: "" }}
        onClose={() => {}}
        loadFile={async (path) => file(path, path === FILE_A ? "a-disk" : "b-disk", "v1")}
        saveFile={saveFile}
      />,
    );
    await waitFor(() => expect(editor().value).toBe("a-disk"));
    fireEvent.change(editor(), { target: { value: "a-taslak" } });

    rerender(<ArtifactPanel artifact={{ path: FILE_B, content: "" }} onClose={() => {}} loadFile={async (path) => file(path, "b-disk", "v1")} saveFile={saveFile} />);
    await waitFor(() => expect(editor().value).toBe("b-disk"));

    rerender(<ArtifactPanel artifact={{ path: FILE_A, content: "" }} onClose={() => {}} loadFile={async (path) => file(path, "a-disk", "v1")} saveFile={saveFile} />);
    await waitFor(() => expect(editor().value).toBe("a-taslak"));
    expect(editor().className).toContain("dirty");
  });
});
