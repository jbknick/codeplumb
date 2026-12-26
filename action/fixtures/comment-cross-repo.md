### Callers in other repositories (4)

- `DELETE /sessions/{}` is removed here and is called by `acme/web`.
- `GET /users/{}` is called by `acme/web`. `acme/web#77` also changes that call.
- `GET /users/{}` is called by `acme/mobile`.
- `POST /orders/{}` may be called by `acme/shop#12`, `acme/shop#13`.

### Endpoints changed in other repositories (2)

- `GET /users/{}` is served by `acme/api`. `acme/api#31` changes it.
- `ANY /invoices` may be changed by `acme/billing#31`.
