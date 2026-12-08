package p
open class Base {
  protected fun hook() {}
}
class Sub : Base() {
  fun go() { hook() }
}
