package p
fun make() {}
class Box {
  fun make() {}
  companion object {
    fun build() { make() }
  }
}
