export interface PaginationQuery {
  limit?: string;
  page?: string;
}

export interface ParsedPagination {
  limit: number;
  page: number;
  skip: number;
}

export const parsePagination = (query: PaginationQuery): ParsedPagination => {
  const page = Math.max(1, Number.parseInt(query.page ?? '1', 10) || 1);
  const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit ?? '10', 10) || 10));

  return { page, limit, skip: (page - 1) * limit };
};

export interface PaginationMeta {
  limit: number;
  page: number;
  total: number;
  totalPages: number;
}

export const buildPaginationMeta = (page: number, limit: number, total: number): PaginationMeta => {
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

  return { page, limit, total, totalPages };
};
