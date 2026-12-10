package p;
import jakarta.ws.rs.*;

@Path("/r")
public class R {
  @Path("/sub") public S sub() { return new S(); }
}
