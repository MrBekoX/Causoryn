package p
class C {
  val act: () -> Unit = {}
  fun act(x: Int) {}
  fun go() { act(1) }
}
