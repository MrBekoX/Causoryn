package p
import io.ktor.server.application.*
import io.ktor.server.routing.*
import io.ktor.server.response.*
import io.ktor.http.*

const val BASE = "/api"

fun Application.module() {
  routing {
    get(BASE + "/x") { }
    get("$BASE/y") { }
  }
}
