package p;
import jakarta.ws.rs.*;

@Path(value = "/r")
public class R {
  @GET @Path(value = "/x") public String x() { return ""; }
}
