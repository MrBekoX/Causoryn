package p
fun helper() {}
fun run() {
  class Local {
    fun go() { helper() }
  }
  Local().go()
}
