package p
class Box {
  companion object {
    fun make() = Box()
  }
}
fun run() { Box.make() }
