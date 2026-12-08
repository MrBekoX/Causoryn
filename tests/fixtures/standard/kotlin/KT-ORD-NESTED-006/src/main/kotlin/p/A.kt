package p
open class Base {
  fun hi() {}
}
class Sub : Base() {
  fun go() { hi() }
}
