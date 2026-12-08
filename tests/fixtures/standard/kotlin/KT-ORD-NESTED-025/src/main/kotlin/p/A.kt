package p
class Box(val n: Int) {
  constructor() : this(init())
  companion object {
    fun init() = 1
  }
}
