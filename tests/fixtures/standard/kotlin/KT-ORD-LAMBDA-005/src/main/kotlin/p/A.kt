package p
class Box {
  fun fill() {}
}
fun run(b: Box) {
  with(b) { fill() }
}
