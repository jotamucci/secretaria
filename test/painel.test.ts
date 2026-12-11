import { describe, expect, it } from "vitest";
import { horariosParaTexto, lerFormularioEscritorio, textoParaJanelas } from "../src/painel/formulario.js";
import { h } from "../src/painel/html.js";
import { criarCookie, LimiteTentativas, sessaoValida } from "../src/painel/sessao.js";

describe("horários do formulário", () => {
  it("lê formatos comuns", () => {
    expect(textoParaJanelas("09:00-12:00, 14:00-18:00", "Seg")).toEqual([["09:00", "12:00"], ["14:00", "18:00"]]);
    expect(textoParaJanelas("9-12; 14:30-18", "Seg")).toEqual([["09:00", "12:00"], ["14:30", "18:00"]]);
    expect(textoParaJanelas("9 às 12", "Seg")).toEqual([["09:00", "12:00"]]);
    expect(textoParaJanelas("  ", "Seg")).toEqual([]);
  });
  it("recusa entradas inválidas com mensagem clara", () => {
    expect(() => textoParaJanelas("12:00-09:00", "Segunda")).toThrow(/Segunda: o início/);
    expect(() => textoParaJanelas("manhã", "Terça")).toThrow(/Terça: não entendi/);
    expect(() => textoParaJanelas("25:00-26:00", "Quarta")).toThrow(/inválido/);
  });
  it("ida e volta", () => {
    expect(horariosParaTexto({ "1": [["09:00", "12:00"], ["14:00", "18:00"]] }, 1)).toBe("09:00-12:00, 14:00-18:00");
    expect(horariosParaTexto({}, 0)).toBe("");
  });
});

describe("lerFormularioEscritorio", () => {
  const base = {
    nome: "Souza Advocacia", advogado_nome: "Dra. Ana", areas_atuacao: "trabalhista", endereco: "", atende_online: "on",
    duracao_consulta_min: "60", antecedencia_min_horas: "2", retomar_bot_horas: "12", dia_1: "09:00-18:00", ativo: "on",
    advogado_whatsapp: "5511999999999", uazapi_url: "https://x.uazapi.com/", uazapi_token: "",
  };
  it("normaliza e mantém o token quando vazio", () => {
    const d = lerFormularioEscritorio({ ...base, advogado_whatsapp: "+55 (11) 99999-9999" });
    expect(d.advogado_whatsapp).toBe("5511999999999");
    expect(d.uazapi_url).toBe("https://x.uazapi.com");
    expect("uazapi_token" in d).toBe(false);
    expect(d.horarios).toEqual({ "1": [["09:00", "18:00"]] });
    expect(d.endereco).toBeNull();
  });
  it("valida campos", () => {
    expect(() => lerFormularioEscritorio({ ...base, nome: " " })).toThrow(/Nome do escritório/);
    expect(() => lerFormularioEscritorio({ ...base, dia_1: "" })).toThrow(/pelo menos um dia/);
    expect(() => lerFormularioEscritorio({ ...base, atende_online: undefined as any })).toThrow(/endereço ou marque/);
    expect(() => lerFormularioEscritorio({ ...base, advogado_whatsapp: "11999999999" })).toThrow(/DDI/);
    expect(() => lerFormularioEscritorio({ ...base, uazapi_url: "http://x" })).toThrow(/https/);
  });
});

describe("sessão do painel", () => {
  it("cookie válido, expirado e adulterado", () => {
    const c = criarCookie("segredo", true, 1_000).split(";")[0];
    expect(sessaoValida("segredo", c, 2_000)).toBe(true);
    expect(sessaoValida("outro", c, 2_000)).toBe(false);
    expect(sessaoValida("segredo", c, 1_000 + 8 * 86_400_000)).toBe(false);
    const [nomeValor] = [c];
    const adulterado = nomeValor.slice(0, -1) + (nomeValor.endsWith("0") ? "1" : "0");
    expect(sessaoValida("segredo", adulterado, 2_000)).toBe(false);
    expect(sessaoValida("segredo", undefined)).toBe(false);
  });
  it("limita tentativas", () => {
    const l = new LimiteTentativas(2, 1000);
    l.falhou("ip", 0); l.falhou("ip", 1);
    expect(l.bloqueado("ip", 2)).toBe(true);
    expect(l.bloqueado("ip", 2000)).toBe(false);
  });
});

it("escapa HTML", () => expect(h(`<script>"x"&'y'`)).toBe("&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;"));

import { lerCredencialGoogle } from "../src/calendario.js";
describe("credencial do Google", () => {
  it("lê o e-mail da conta de serviço e explica erros", () => {
    expect(lerCredencialGoogle(undefined)).toBeNull();
    expect(lerCredencialGoogle(JSON.stringify({ client_email: "robo@proj.iam.gserviceaccount.com", private_key: "k" }))).toMatchObject({ email: "robo@proj.iam.gserviceaccount.com" });
    expect(lerCredencialGoogle("psql 'abc'")).toMatchObject({ erro: expect.stringMatching(/JSON válido/) });
    expect(lerCredencialGoogle("{}")).toMatchObject({ erro: expect.stringMatching(/client_email/) });
  });
});
