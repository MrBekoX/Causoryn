package p
class Box {
  fun add(x: Int) {}
}
fun Box.add(x: Int, y: Int) {}
fun run(b: Box) { b.add(1, 2) }
