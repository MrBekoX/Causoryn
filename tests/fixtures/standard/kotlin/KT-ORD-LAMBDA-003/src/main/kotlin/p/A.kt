package p
fun helper() {}
fun run(): Runnable = object : Runnable {
  override fun run() { helper() }
}
