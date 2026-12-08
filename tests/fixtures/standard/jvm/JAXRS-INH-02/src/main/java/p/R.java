package p;
import jakarta.ws.rs.*;

@Path("/r")
public class R extends Base {
  @Override public String x() { return "r"; }
}
