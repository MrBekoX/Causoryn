package p
import io.ktor.server.application.*
import io.ktor.server.routing.*
import io.ktor.server.response.*
import io.ktor.http.*
import io.ktor.server.auth.*

fun Application.module() {
  install(Authentication) { basic("a") { validate { null } } }
  routing {
    authenticate("a") {
      get("/private") { }
      route("/p2") { post { } }
    }
    get("/public") { }
  }
}
