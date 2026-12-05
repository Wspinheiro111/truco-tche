import { describe, expect, it } from "vitest";
import { SocketBindings } from "./socketBindings";

describe("SocketBindings (P2-23-03)", () => {
  it("cada troca de mesa dá uma marca nova; A→B→A não volta à marca antiga", () => {
    const bindings = new SocketBindings();
    bindings.set("s1", "A");
    const first = bindings.mark("s1");
    bindings.set("s1", "B");
    bindings.set("s1", "A");
    expect(bindings.get("s1")).toBe("A");
    expect(bindings.mark("s1")).not.toBe(first);
  });

  it("sair e voltar para a mesma mesa também troca a marca", () => {
    const bindings = new SocketBindings();
    bindings.set("s1", "A");
    const first = bindings.mark("s1");
    expect(bindings.delete("s1")).toBe(true);
    expect(bindings.mark("s1")).toBeUndefined();
    bindings.set("s1", "A");
    expect(bindings.mark("s1")).not.toBe(first);
  });

  it("regravar a mesma mesa mantém a marca (sincronização e reconexão não cancelam ações legítimas)", () => {
    const bindings = new SocketBindings();
    bindings.set("s1", "A");
    const first = bindings.mark("s1");
    bindings.set("s1", "A");
    expect(bindings.mark("s1")).toBe(first);
  });

  it("sockets diferentes têm marcas independentes, e clear apaga tudo", () => {
    const bindings = new SocketBindings();
    bindings.set("s1", "A");
    bindings.set("s2", "A");
    expect(bindings.mark("s1")).not.toBe(bindings.mark("s2"));
    bindings.clear();
    expect(bindings.size).toBe(0);
    expect(bindings.mark("s1")).toBeUndefined();
  });
});
