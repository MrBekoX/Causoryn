package p;
import jakarta.ws.rs.*;

@Path("/")
public class R {
  @GET @Path("x") public String x() { return ""; }
  @GET public String root() { return ""; }
}
