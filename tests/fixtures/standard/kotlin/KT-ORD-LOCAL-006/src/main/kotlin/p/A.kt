package p
fun cb() {}
fun run(f: (() -> Unit) -> Unit) {
  f { }
  val g = { cb: () -> Unit -> cb() }
}
