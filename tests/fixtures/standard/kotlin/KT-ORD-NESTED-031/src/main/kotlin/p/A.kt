package p
fun hi() {}
interface I {
  fun hi() {}
}
class Box {
  companion object : I
  fun go() { hi() }
}
