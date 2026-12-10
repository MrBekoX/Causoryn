package p;
import jakarta.ws.rs.*;

@Path("/r")
public class R {
  @LOCK @Path("/x") public String x() { return ""; }
}
