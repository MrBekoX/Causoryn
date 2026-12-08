package p
class FakeRoute {
  fun get(p: String, h: () -> Unit) { }
  fun route(p: String, h: FakeRoute.() -> Unit) { }
}
fun routing(b: FakeRoute.() -> Unit) { FakeRoute().b() }
fun setup() {
  routing {
    get("/not-ktor") { }
    route("/x") { get("/y") { } }
  }
}
