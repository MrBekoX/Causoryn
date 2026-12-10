package p
open class Base {
  fun hi() {}
}
class Outer {
  fun hi() {}
  inner class In : Base() {
    fun go() { hi() }
  }
}
