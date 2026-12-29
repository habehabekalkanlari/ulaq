import { describe, expect, test } from "bun:test";
import { filterListing, isSensitiveName, isSensitivePath } from "../src/readguard";

describe("hassas ad tespiti", () => {
  test(".env ailesi yakalanır", () => {
    for (const n of [".env", ".env.local", ".env.production", ".ENV"]) {
      expect(isSensitiveName(n)).toBe(true);
    }
  });

  test("config.yaml ve yedekleri yakalanır", () => {
    for (const n of ["config.yaml", "config.yml", "config.yaml.yedek", "config.yaml.yedek.20261227-212539"]) {
      expect(isSensitiveName(n)).toBe(true);
    }
  });

  test("anahtar/parola dosyaları yakalanır", () => {
    for (const n of ["id_rsa", "id_ed25519", "server.pem", "keystore.jks", ".npmrc", "credentials.json", ".pgpass"]) {
      expect(isSensitiveName(n)).toBe(true);
    }
  });

  test("token/secret kelime parçası yakalanır", () => {
    for (const n of ["api_token.json", "my-token.txt", "client_secret.yaml", "apiKey.env", "private_key.pem"]) {
      expect(isSensitiveName(n)).toBe(true);
    }
  });

  test(".ssh / .gnupg / .aws / .kube dizinleri yakalanır", () => {
    for (const n of [".ssh", ".gnupg", ".aws", ".kube"]) {
      expect(isSensitiveName(n)).toBe(true);
    }
  });

  test("normal kod dosyaları etkilenmez (yanlış pozitif yok)", () => {
    for (const n of [
      "README.md",
      "calllog.ts",
      "tokenizer.ts", // 'token' ayrı parça değil
      "config.ts", // config.yaml değil
      "environment.ts",
      "agent.ts",
      "bridge.sh",
      "package.json",
      "agents.md",
    ]) {
      expect(isSensitiveName(n)).toBe(false);
    }
  });

  test("boş ve . / .. güvenli sayılır", () => {
    expect(isSensitiveName("")).toBe(false);
    expect(isSensitiveName(".")).toBe(false);
    expect(isSensitiveName("..")).toBe(false);
  });
});

describe("mutlak yol taraması", () => {
  test("yolun herhangi bir segmentinde .env varsa reddedilir", () => {
    expect(isSensitivePath("/home/u/proje/.env")).toBe(true);
    expect(isSensitivePath("/home/u/proje/src/.env/../x.ts")).toBe(true);
    expect(isSensitivePath("/home/u/.ssh/id_rsa")).toBe(true);
  });

  test("normal yol geçer", () => {
    expect(isSensitivePath("/home/u/Desktop/ulaq/packages/core/src/agent.ts")).toBe(false);
    expect(isSensitivePath("/home/u/.ulaq/bots/kodcu/profile.yaml")).toBe(false);
  });

  test("~/.ulaq altındaki config ve anahtar dosyaları reddedilir", () => {
    expect(isSensitivePath("/home/u/.ulaq/config.yaml")).toBe(true);
    expect(isSensitivePath("/home/u/.ulaq/config.yaml.yedek")).toBe(true);
    expect(isSensitivePath("/home/u/.ulaq/secrets.json")).toBe(true);
    expect(isSensitivePath("/home/u/.ulaq/api_token.json")).toBe(true);
    expect(isSensitivePath("/home/u/.ulaq/config.yaml.yedek.20261227-212539")).toBe(true);
  });
});

describe("listeleme filtresi", () => {
  test("hassas satırlar düşer, sayısı bildirilir", () => {
    const listing = [".env", ".env.example", "config.yaml", "README.md", "src/", "src/app.ts", "src/api_token.json"].join("\n");
    const { output, hidden } = filterListing(listing);
    expect(hidden).toBe(4);
    expect(output).not.toContain(".env");
    expect(output).not.toContain("config.yaml");
    expect(output).not.toContain("api_token.json");
    expect(output).toContain("README.md");
    expect(output).toContain("src/app.ts");
  });

  test("hassas giriş yoksa çıktı değişmez", () => {
    const listing = ["README.md", "src/", "src/app.ts"].join("\n");
    const { output, hidden } = filterListing(listing);
    expect(hidden).toBe(0);
    expect(output).toBe(listing);
  });

  test("boş çıktı güvenli", () => {
    expect(filterListing("")).toEqual({ output: "", hidden: 0 });
  });
});
