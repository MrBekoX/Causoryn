package p;
import javax.ws.rs.*;

@Path("/r")
public class R {
  @Path("/sub") public S sub() { return new S(); }
}
