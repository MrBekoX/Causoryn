package p
class Outer {
  fun a() {}
  inner class In {
    fun go() { a() }
  }
}
