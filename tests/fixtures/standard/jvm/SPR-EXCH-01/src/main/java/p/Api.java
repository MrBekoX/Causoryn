package p;
import org.springframework.web.service.annotation.*;

@HttpExchange("/api")
public interface Api {
  @GetExchange("/x") String x();
  @PostExchange("/y") String y();
}
