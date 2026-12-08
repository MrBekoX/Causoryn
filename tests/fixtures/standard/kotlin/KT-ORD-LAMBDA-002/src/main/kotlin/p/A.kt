package p
class Box {
  fun fill() {}
}
fun helper() {}
fun run() {
  Box().apply { fill() }
  helper()
}
