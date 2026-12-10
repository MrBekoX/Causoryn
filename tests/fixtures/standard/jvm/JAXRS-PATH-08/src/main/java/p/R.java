package p;
import jakarta.ws.rs.*;

@Path("/r")
public class R {
  @GET @Path("/{id: [0-9]+}") public String x(@PathParam("id") String id) { return ""; }
}
