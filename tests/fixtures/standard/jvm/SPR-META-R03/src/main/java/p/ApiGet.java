package p;
import java.lang.annotation.*;
import org.springframework.core.annotation.AliasFor;

@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
@JsonGet
public @interface ApiGet {
  @AliasFor(annotation = JsonGet.class, attribute = "value")
  String[] value() default {};
}
