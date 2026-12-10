package p
fun a() {}
class Outer {
  fun a() {}
  class Nested {
    fun go() { a() }
  }
}
