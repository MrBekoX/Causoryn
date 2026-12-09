package app

import "net/http"

func makeHandler(name string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(name)) }
}

func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/who", makeHandler("who"))
	return mux
}
