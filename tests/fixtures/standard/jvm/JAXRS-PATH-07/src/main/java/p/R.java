package p;
import jakarta.ws.rs.*;

@Path("/users/{userId}")
public class R {
  @GET @Path("/orders/{orderId}") public String o(@PathParam("userId") String u, @PathParam("orderId") String o) { return ""; }
}
