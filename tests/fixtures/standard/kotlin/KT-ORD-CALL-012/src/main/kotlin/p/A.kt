package p
class Box {
  companion object {
    @JvmStatic fun make() = Box()
  }
  fun again() = make()
}
