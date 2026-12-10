package p
class Box {
  companion object {
    fun make() = Box()
  }
  fun again() = make()
}
