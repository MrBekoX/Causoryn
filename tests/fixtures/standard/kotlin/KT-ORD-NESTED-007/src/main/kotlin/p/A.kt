package p
open class Base {
  open fun hi() {}
}
class Sub : Base() {
  override fun hi() {}
  fun go() { hi() }
}
