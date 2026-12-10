package p;
import jakarta.ws.rs.*;

@Path("/r")
@Produces("application/json")
public class R {
  @POST @Path("/x") @Consumes("application/json") public String x(String body) { return ""; }
}
