package p
abstract class Job {
  fun run() { work() }
  abstract fun work()
}
