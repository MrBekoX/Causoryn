package p
class C {
  fun log() {}
  fun go(xs: List<Int>) {
    xs.forEach {
      fun log() {}
      log()
    }
  }
}
