package p
class Box {
  fun show() {}
}
fun Box.show() {}
fun run(b: Box) { b.show() }
