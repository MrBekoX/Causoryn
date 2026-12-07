/**
 * Overloads that a supertype outside the request may add. A member a type declares itself keeps its level only
 * when no other declaration of its name and argument count is a member of the same type, and the worker cannot
 * see the members of a supertype outside the request: `setTag(String)` of a class that extends a library view
 * competes with the library's `setTag(Object)`, and the call picks by the types of its arguments (JLS 15.12.2;
 * Kotlin specification, Overload resolution, Choosing the most specific candidate). A call with no argument still
 * binds the own declaration when that has no parameter: a method of the same signature overrides (JLS 8.4.8.1,
 * 8.4.2) and Kotlin requires `override`. The library supertypes an enum, a record or an annotation class has
 * implicitly are modelled member by member (JLS 8.9.3, 8.10), so they do not open the chain.
 */
import { afterAll, describe, expect, it } from "vitest";
import { KotlinSession, edgeLines as kotlinLines, type KotlinResponse } from "./fixtures/kotlin/session.js";
import { analyzeJava, edgeLines as javaLines } from "./fixtures/java/harness.js";

const kotlin = new KotlinSession();
afterAll(async () => {
  await kotlin.close();
});

const OPEN =
  "a supertype outside the request, or one bound through a wildcard import in an incomplete request, may declare the name nearer";

type Reasoned = { edges: readonly { kind: string; ambiguity?: { reason: string } }[] };
const reasons = (response: Reasoned): string[] => response.edges.filter((edge) => edge.kind === "CALLS" && edge.ambiguity !== undefined).map((edge) => (edge.ambiguity as { reason: string }).reason);

const java = (files: Record<string, string>) => analyzeJava(Object.entries(files).map(([path, content]) => ({ path, content })));
const kt = (files: Record<string, string>): Promise<KotlinResponse> =>
  kotlin.analyze(Object.entries(files).map(([path, content]) => ({ path: `src/main/kotlin/${path}`, content })));
const only = (lines: string[], caller: string): string[] => lines.filter((line) => line.includes(caller));

describe("Java: an own method on a receiver with a supertype outside the request", () => {
  it("setTag(String) next to an outside View.setTag(Object) is capped for a call with an argument", async () => {
    const response = await java({
      "p/MyView.java": "package p;\nimport android.view.View;\nclass MyView extends View {\n  void setTag(String s) {}\n  void go(Object o) { setTag(o); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.MyView.go -> p.MyView.setTag heuristic"]);
    expect(reasons(response)).toEqual([OPEN]);
  });

  it("this.setTag(o) is capped the same way", async () => {
    const response = await java({
      "p/MyView.java": "package p;\nimport android.view.View;\nclass MyView extends View {\n  void setTag(String s) {}\n  void go(Object o) { this.setTag(o); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.MyView.go -> p.MyView.setTag heuristic"]);
    expect(reasons(response)).toEqual([OPEN]);
  });

  it("an outside interface opens the chain as well", async () => {
    const response = await java({
      "p/Task.java": "package p;\nimport java.io.Closeable;\nclass Task implements Closeable {\n  public void close() {}\n  void note(String s) {}\n  void go() { note(\"x\"); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Task.go -> p.Task.note heuristic"]);
    expect(reasons(response)).toEqual([OPEN]);
  });

  it("an outside supertype two levels up opens the chain", async () => {
    const response = await java({
      "p/Base.java": "package p;\nimport android.view.View;\nclass Base extends View {}\n",
      "p/MyView.java": "package p;\nclass MyView extends Base {\n  void setTag(String s) {}\n  void go(Object o) { setTag(o); }\n}\n",
    });
    expect(only(javaLines(response, "CALLS"), "MyView.go")).toEqual(["p.MyView.go -> p.MyView.setTag heuristic"]);
  });

  it("a call with no argument keeps its level: the own method has no parameter and overrides", async () => {
    const response = await java({
      "p/MyView.java": "package p;\nimport android.view.View;\nclass MyView extends View {\n  void reset() {}\n  void go() { reset(); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.MyView.go -> p.MyView.reset verified"]);
  });

  it("a call with no argument to a varargs method is capped: an outside method with no parameter binds first", async () => {
    const response = await java({
      "p/MyView.java": "package p;\nimport android.view.View;\nclass MyView extends View {\n  void reset(Object... rest) {}\n  void go() { reset(); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.MyView.go -> p.MyView.reset heuristic"]);
    expect(reasons(response)).toEqual([OPEN]);
  });

  it("a closed chain keeps its level", async () => {
    const response = await java({
      "p/Base.java": "package p;\nclass Base {\n  void other() {}\n}\n",
      "p/MyView.java": "package p;\nclass MyView extends Base {\n  void setTag(String s) {}\n  void go(Object o) { setTag(o); }\n}\n",
    });
    expect(only(javaLines(response, "CALLS"), "MyView.go")).toEqual(["p.MyView.go -> p.MyView.setTag verified"]);
  });

  it("a method of an outer type with an outside supertype is capped when an inner class calls it", async () => {
    const response = await java({
      "p/Outer.java": "package p;\nimport android.view.View;\nclass Outer extends View {\n  void setTag(String s) {}\n  class Inner {\n    void go(Object o) { setTag(o); }\n  }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Outer.Inner.go -> p.Outer.setTag heuristic"]);
    expect(reasons(response)).toEqual([OPEN]);
  });

  it("a static method called through its type name is capped", async () => {
    const response = await java({
      "p/MyView.java": "package p;\nimport android.view.View;\nclass MyView extends View {\n  static void make(String s) {}\n}\n",
      "p/User.java": "package p;\nclass User {\n  void go(Object o) { MyView.make(\"x\"); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.User.go -> p.MyView.make heuristic"]);
    expect(reasons(response)).toEqual([OPEN]);
  });

  it("a single static import of a member of such a type is capped", async () => {
    const response = await java({
      "p/MyView.java": "package p;\nimport android.view.View;\nclass MyView extends View {\n  static void make(String s) {}\n}\n",
      "p/User.java": "package p;\nimport static p.MyView.make;\nclass User {\n  void go() { make(\"x\"); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.User.go -> p.MyView.make heuristic"]);
  });

  it("a method of an interface with an outside super-interface is capped", async () => {
    const response = await java({
      "p/Api.java": "package p;\nimport java.io.Closeable;\ninterface Api extends Closeable {\n  default void note(String s) {}\n  default void go() { note(\"x\"); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Api.go -> p.Api.note heuristic"]);
  });
});

describe("Java: enums and records have their library supertypes modelled member by member", () => {
  it("an enum method with an argument and no member of its name in Enum keeps its level", async () => {
    const response = await java({ "p/Mode.java": "package p;\npublic enum Mode {\n  A;\n  void note(String s) {}\n  void go() { note(\"x\"); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.Mode.go -> p.Mode.note verified"]);
  });

  it("an enum method named compareTo with one parameter stays an implicit-declaration doubt", async () => {
    const response = await java({ "p/Mode.java": "package p;\npublic enum Mode {\n  A, B;\n  int compareTo(String s) { return 0; }\n  int cmp() { return compareTo(B); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.Mode.cmp -> p.Mode.compareTo heuristic"]);
    expect(reasons(response)).toEqual([
      "the type has a member of this name and argument count that its declaration does not show (an enum method, a record accessor, or a method of Object or Any), so the declaration found may be an overload of it or the one it implements, and the call may select either",
    ]);
  });

  it("an enum that implements an outside interface is open", async () => {
    const response = await java({
      "p/Mode.java": "package p;\nimport java.io.Closeable;\npublic enum Mode implements Closeable {\n  A;\n  public void close() {}\n  void note(String s) {}\n  void go() { note(\"x\"); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.Mode.go -> p.Mode.note heuristic"]);
  });

  it("a record method with an argument keeps its level: java.lang.Record declares only equals, hashCode and toString (JLS 8.10)", async () => {
    const response = await java({ "p/R.java": "package p;\nrecord R(int a) {\n  int plus(int b) { return a + b; }\n  int go() { return plus(1); }\n}\n" });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.go -> p.R.plus verified"]);
  });

  it("a record that implements an outside interface is open", async () => {
    const response = await java({
      "p/R.java": "package p;\nimport java.io.Closeable;\nrecord R(int a) implements Closeable {\n  public void close() {}\n  int plus(int b) { return a + b; }\n  int go() { return plus(1); }\n}\n",
    });
    expect(javaLines(response, "CALLS")).toEqual(["p.R.go -> p.R.plus heuristic"]);
  });
});

describe("Kotlin: an own function on a receiver with a supertype outside the request", () => {
  it("setTag(s: String) next to an outside View.setTag(Any) is capped for a call with an argument", async () => {
    const response = await kt({
      "p/MyView.kt": "package p\nimport android.view.View\nclass MyView : View() {\n  fun setTag(s: String) {}\n  fun go(o: Any) {\n    setTag(o)\n  }\n}\n",
    });
    expect(only(kotlinLines(response, "CALLS"), "MyView.go")).toEqual(["Method:p.MyView.go -> Method:p.MyView.setTag [heuristic]"]);
    expect(reasons(response)).toContain(OPEN);
  });

  it("this.setTag(o) is capped the same way", async () => {
    const response = await kt({
      "p/MyView.kt": "package p\nimport android.view.View\nclass MyView : View() {\n  fun setTag(s: String) {}\n  fun go(o: Any) {\n    this.setTag(o)\n  }\n}\n",
    });
    expect(only(kotlinLines(response, "CALLS"), "MyView.go")).toEqual(["Method:p.MyView.go -> Method:p.MyView.setTag [heuristic]"]);
  });

  it("an own function declared override does not save the call: it still competes with the other outside overloads", async () => {
    const response = await kt({
      "p/MyView.kt": "package p\nimport android.view.View\nclass MyView : View() {\n  override fun setTag(o: Any?) {}\n  fun go() {\n    setTag(1)\n  }\n}\n",
    });
    expect(only(kotlinLines(response, "CALLS"), "MyView.go")).toEqual(["Method:p.MyView.go -> Method:p.MyView.setTag [heuristic]"]);
    expect(reasons(response)).toContain(OPEN);
  });

  it("a call with no argument keeps its level: the own function has no parameter and overrides", async () => {
    const response = await kt({
      "p/MyView.kt": "package p\nimport android.view.View\nclass MyView : View() {\n  fun reset() {}\n  fun go() {\n    reset()\n  }\n}\n",
    });
    expect(only(kotlinLines(response, "CALLS"), "MyView.go")).toEqual(["Method:p.MyView.go -> Method:p.MyView.reset [verified]"]);
  });

  it("a call with no argument to a function whose parameter has a default is capped: an outside function with no parameter binds first", async () => {
    const response = await kt({
      "p/MyView.kt": "package p\nimport android.view.View\nclass MyView : View() {\n  fun reset(n: Int = 0) {}\n  fun go() {\n    reset()\n  }\n}\n",
    });
    expect(only(kotlinLines(response, "CALLS"), "MyView.go")).toEqual(["Method:p.MyView.go -> Method:p.MyView.reset [heuristic]"]);
    expect(reasons(response)).toContain(OPEN);
  });

  it("a closed chain keeps its level", async () => {
    const response = await kt({
      "p/Base.kt": "package p\nopen class Base {\n  fun other() {}\n}\n",
      "p/MyView.kt": "package p\nclass MyView : Base() {\n  fun setTag(s: String) {}\n  fun go(o: Any) {\n    setTag(\"x\")\n  }\n}\n",
    });
    expect(only(kotlinLines(response, "CALLS"), "MyView.go")).toEqual(["Method:p.MyView.go -> Method:p.MyView.setTag [verified]"]);
  });

  it("a function of an outer class with an outside supertype is capped when an inner class calls it", async () => {
    const response = await kt({
      "p/Outer.kt": "package p\nimport android.view.View\nclass Outer : View() {\n  fun setTag(s: String) {}\n  inner class Inner {\n    fun go() {\n      setTag(\"x\")\n    }\n  }\n}\n",
    });
    expect(only(kotlinLines(response, "CALLS"), "Inner.go")).toEqual(["Method:p.Outer.Inner.go -> Method:p.Outer.setTag [heuristic]"]);
  });

  it("a function of a companion object with an outside supertype is capped", async () => {
    const response = await kt({
      "p/Outer.kt": "package p\nimport java.io.Closeable\nclass Outer {\n  companion object : Closeable {\n    override fun close() {}\n    fun make(s: String) {}\n  }\n  fun go() {\n    make(\"x\")\n  }\n}\n",
    });
    expect(only(kotlinLines(response, "CALLS"), "Outer.go")).toEqual(["Method:p.Outer.go -> Method:p.Outer.Companion.make [heuristic]"]);
  });

  it("an enum class with a function that takes an argument keeps its level: Enum and Comparable are modelled", async () => {
    const response = await kt({
      "p/Mode.kt": "package p\nenum class Mode {\n  A;\n  fun note(s: String) {}\n  fun go() {\n    note(\"x\")\n  }\n}\n",
    });
    expect(only(kotlinLines(response, "CALLS"), "Mode.go")).toEqual(["Method:p.Mode.go -> Method:p.Mode.note [verified]"]);
  });

  it("an enum class that implements an outside interface is open", async () => {
    const response = await kt({
      "p/Mode.kt": "package p\nimport java.io.Closeable\nenum class Mode : Closeable {\n  A;\n  override fun close() {}\n  fun note(s: String) {}\n  fun go() {\n    note(\"x\")\n  }\n}\n",
    });
    expect(only(kotlinLines(response, "CALLS"), "Mode.go")).toEqual(["Method:p.Mode.go -> Method:p.Mode.note [heuristic]"]);
  });

  it("a data class with a function that takes an argument keeps its level: Any is modelled", async () => {
    const response = await kt({
      "p/D.kt": "package p\ndata class D(val a: Int) {\n  fun plus(b: Int) = a + b\n  fun go() = plus(1)\n}\n",
    });
    expect(only(kotlinLines(response, "CALLS"), "D.go")).toEqual(["Method:p.D.go -> Method:p.D.plus [verified]"]);
  });

  it("an enum function named compareTo with one parameter stays capped as an implicit declaration", async () => {
    const response = await kt({ "p/Mode.kt": "package p\nenum class Mode {\n  A,\n  B;\n  fun compareTo(s: String): Int = 0\n  fun q() = compareTo(\"x\")\n}\n" });
    expect(only(kotlinLines(response, "CALLS"), "Mode.q").filter((line) => line.endsWith("[verified]"))).toEqual([]);
  });
});
