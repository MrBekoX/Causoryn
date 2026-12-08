package p
import io.ktor.server.application.*
import io.ktor.server.routing.*
import io.ktor.server.response.*
import io.ktor.http.*

suspend fun io.ktor.server.routing.RoutingContext.handler() { }

fun Application.module() {
  routing {
    // comment
    get("/h") {
      handler()
    }
    get(
      "/multi"
    ) { }
  }
}
