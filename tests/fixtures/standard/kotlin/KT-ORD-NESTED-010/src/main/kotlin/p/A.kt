package p
interface Greeter {
  fun hi() {}
}
class Impl : Greeter {
  fun go() { hi() }
}
