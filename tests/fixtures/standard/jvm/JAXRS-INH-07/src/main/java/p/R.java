package p;
import jakarta.ws.rs.*;

@Path("/r")
public class R implements Api {
  @GET @Path("/x") public String x() { return ""; }
}
