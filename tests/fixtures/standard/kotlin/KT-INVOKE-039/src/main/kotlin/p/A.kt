package p
object Log {
    fun d() {}
}
fun run(d: Log.() -> Unit) {
    Log.d()
}
