import { describe, expect, test } from "bun:test";
import { parseBotMentions } from "../mentions";

describe("parseBotMentions", () => {
  test("mention'ları ilk geçiş sırasına göre benzersiz döndürür", () => {
    expect(
      parseBotMentions("@kodcu ve @elestirmen, sonra tekrar @kodcu: @hata-avcisi"),
    ).toEqual(["kodcu", "elestirmen", "hata-avcisi"]);
  });

  test("büyük/küçük harfe duyarsızdır ve noktalama/parantezleri ayırır", () => {
    expect(parseBotMentions("(@KODCU), [@Testci]! @Kodcu")).toEqual(["kodcu", "testci"]);
  });

  test("e-posta adreslerindeki @ işaretini mention saymaz", () => {
    expect(
      parseBotMentions("ali@example.com ve ayse@kodcu.dev adreslerine yaz; @arastirmaci bak"),
    ).toEqual(["arastirmaci"]);
    expect(parseBotMentions("bana ali@example.com adresinden yaz")).toEqual([]);
  });

  test("geçersiz veya boş mention'ları yok sayar", () => {
    expect(parseBotMentions("")).toEqual([]);
    expect(parseBotMentions("sadece @ işareti")).toEqual([]);
    expect(parseBotMentions("@-baslangic @_altcizgi @gecerli_id-2")).toEqual(["gecerli_id-2"]);
  });
});
