package p
open class Base<T> {
  fun hi(t: T) {}
}
class Sub : Base<String>() {
  fun go() { hi("a") }
}
